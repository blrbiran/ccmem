import { openDb, runInTransaction } from './db.mjs';
import { RETRIEVABLE_WHERE } from './injectable.mjs';
import { parseIdList, writeRecentInjection } from './recent-injections.mjs';
import { promptLimit, scoreOf, selectRanked } from './retrieval.mjs';
import { registerSession } from './session-context.mjs';

/*
 * What a session has been given, and what it is given next (spec 2026-12-24-session-scoped-recall-design.md §3).
 *
 * Memories go into the conversation once. `recent_injections` is the record: a `window_start` row when a conversation
 * begins or loses its history, then one row per prompt. A memory counts as delivered for WINDOW_PROMPTS prompts, so a
 * record that outlived its text (a rewind, a process that ended before sending) hides it for that long at most.
 */
const WINDOW_START = 'window_start';
/** A window a prompt had to open: the session began before this code, or its start was not recorded. No stable rules yet. */
const WINDOW_OPENED_BY_PROMPT = 'window_opened_by_prompt';
export const WINDOW_PROMPTS = 20;
/** Below every host's limit on one hook's text (spec §8). */
export const DELIVERY_MAX_BYTES = 8192;

const INTRO = 'ccmem: notes from earlier sessions. They may be out of date; the current request wins.';

/** The rows as the model sees them, whole rows in order; one that does not fit is skipped and the next is tried. */
export function renderDelivery(rows, maxBytes = DELIVERY_MAX_BYTES) {
  const kept = [];
  const lines = [INTRO];
  let bytes = Buffer.byteLength(INTRO);
  for (const row of rows) {
    const line = `[m${row.id}, ${new Date(Number(row.created_at)).toISOString().slice(0, 10)}] ${row.content}`;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > maxBytes) continue;
    bytes += size;
    lines.push(line);
    kept.push(row);
  }
  return { text: kept.length ? lines.join('\n') : '', rows: kept };
}

/**
 * The store as a delivering hook uses it: read whatever its schema's age, and written with little patience. Another writer
 * can hold the store for seconds (a schema repair), and the host drops a hook that waits that long, with its memories.
 */
const RECORD_WAIT_MS = 300;
export function openForDelivery() {
  const db = openDb({ readStale: true });
  if (db.pendingMigration === undefined) db.exec(`PRAGMA busy_timeout = ${RECORD_WAIT_MS}`);
  return db;
}

const windowRow = (db, sessionId) => db.prepare(
  'SELECT id, inject_source, mem_ids FROM recent_injections WHERE session_id = ? AND inject_source IN (?, ?) ORDER BY id DESC LIMIT 1'
).get(sessionId ?? '', WINDOW_START, WINDOW_OPENED_BY_PROMPT);

/** Whether this conversation already holds the text a session start sends. */
export const hasStartText = (db, sessionId) => windowRow(db, sessionId)?.inject_source === WINDOW_START;

/** The ids delivered in this session's current window, newest first; null when it has none. */
export function readWindow(db, sessionId) {
  const start = windowRow(db, sessionId);
  if (!start) return null;
  const prompts = db.prepare(
    'SELECT mem_ids FROM recent_injections WHERE session_id = ? AND id > ? ORDER BY id DESC LIMIT ?'
  ).all(sessionId, start.id, WINDOW_PROMPTS);
  const rows = prompts.length < WINDOW_PROMPTS ? [...prompts, start] : prompts;
  return [...new Set(rows.flatMap((row) => parseIdList(row.mem_ids)))];
}

/** After a compaction: the rows most recently delivered, so a run that is compacted midway keeps what it was using. */
export function lastDelivered(db, sessionId, { projectKey, limit, exclude }) {
  const skip = new Set(exclude);
  const ids = (readWindow(db, sessionId) ?? []).filter((id) => !skip.has(id));
  const byId = new Map(db.prepare(
    `SELECT id, content, created_at FROM memories
     WHERE id IN (SELECT value FROM json_each(?)) AND (scope = 'global' OR project_key = ?) ${RETRIEVABLE_WHERE}`
  ).all(JSON.stringify(ids), projectKey).map((row) => [row.id, row]));
  return ids.flatMap((id) => byId.get(id) ?? []).slice(0, limit);
}

// UNIQUE(session_id, prompt_idx) ON CONFLICT REPLACE: a second start takes the place of the first, with a new id.
const writeWindow = (db, sessionId, source, ids, agent) => writeRecentInjection(db, sessionId, 0, source, ids, null, agent);

const round = (value) => Number(value.toFixed(3));

/**
 * Runs a write of the delivery record. What a session is sent never depends on whether the record can be kept: a failure
 * is answered, for the hook's metrics line, instead of thrown. `diagnose` counts it.
 */
function recording(write) {
  try {
    return { value: write() };
  } catch (error) {
    process.stderr.write(`ccmem: delivery not recorded (${error.message})\n`);
    return { error: error.message };
  }
}

/** Registers the session a hook speaks for; answers like `recordStart`. */
export const recordSession = (db, session) => recording(() => registerSession(db, session)).error ?? null;

/** Records the text a session start sends; answers the error of a record that could not be written, else null. */
export const recordStart = (db, sessionId, ids, agent) =>
  recording(() => runInTransaction(db, () => writeWindow(db, sessionId, WINDOW_START, ids, agent))).error ?? null;

/**
 * Chooses a prompt's rows and records them, in one transaction so that two prompts of a session cannot both take a row
 * or an index. `record: false` (a store that cannot be written, a session without an id) chooses against no window: a
 * row may repeat, and is never hidden by a record that could not be kept up. `live()` turns false once the hook has
 * answered without this result; nothing is recorded then.
 */
export function deliverToPrompt(db, ranking, config, { sessionId, agent, record, live }) {
  const choose = (ids) => {
    const delivered = new Map(ids.length ? db.prepare(
      'SELECT id, created_at FROM memories WHERE id IN (SELECT value FROM json_each(?))'
    ).all(JSON.stringify(ids)).map((row) => [row.id, row.created_at]) : []);
    const selection = selectRanked(db, ranking, { limit: promptLimit(config), delivered });
    return { ...selection, ...renderDelivery(selection.rows) };
  };
  if (!record) return choose([]);
  const { value, error } = recording(() => runInTransaction(db, () => {
    if (!live()) return { text: '', rows: [], relevant: 0, repeated: 0 };
    const window = readWindow(db, sessionId);
    if (window === null) writeWindow(db, sessionId, WINDOW_OPENED_BY_PROMPT, [], agent);
    const chosen = choose(window ?? []);
    const ids = chosen.rows.map((row) => row.id);
    const index = Number(db.prepare('SELECT MAX(prompt_idx) AS n FROM recent_injections WHERE session_id = ?').get(sessionId).n ?? 0) + 1;
    writeRecentInjection(db, sessionId, index, 'user_prompt_submit', ids, chosen.rows.map((row) => {
      const { fused, semantic, lexical } = scoreOf(row);
      return { id: row.id, cos: round(semantic), lex: round(lexical), f: round(fused) };
    }), agent);
    if (ids.length) {
      db.prepare(
        `INSERT INTO memory_feedback (session_id, injection_source, injected_ids, outcome, agent, recorded_at)
         VALUES (?, 'user_prompt_submit', ?, 'unknown', ?, ?)`
      ).run(sessionId, JSON.stringify(ids), agent, Date.now());
    }
    return chosen;
  }));
  return error === undefined ? value : { ...choose([]), error };
}
