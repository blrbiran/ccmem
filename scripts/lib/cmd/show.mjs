import { recentInjectionHistoryForMemory } from '../recent-injections.mjs';
import { parseMemoryId } from '../memory-id.mjs';

export async function cmdShow(db, { id }) {
  const memId = parseMemoryId(id);
  const row = memId != null
    ? db.prepare(`SELECT * FROM memories WHERE id = ?`).get(memId)
    : null;

  if (!row) {
    return null;
  }

  return {
    ...row,
    injection_history: recentInjectionHistoryForMemory(db, memId, 10)
  };
}
