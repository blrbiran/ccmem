/**
 * Replay real prompts against the store as it stood when each was asked (spec: ccmem_paper
 * 2026-12-23-historical-replay-evaluation-design.md §6). One arm per call, each on its own scratch copy of the bundle's
 * store: prompts run in time order and only rows whose visibility changed are touched, so the REAL retrieveMemories
 * reads a store that holds exactly the arm's population. Query vectors are frozen; no provider is called.
 */
import { constants, copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { defaultDataRoot } from '../../lib/paths.mjs';
import { deriveFacts, intervalsFor } from './visibility.mjs';

class EvalError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** The production store, or anything that is not a dedicated directory, is refused by name. */
function assertIsolatedRoot(root) {
  const production = defaultDataRoot();
  if (!root || path.resolve(root) === path.resolve(homedir()) || path.resolve(root) === production || path.resolve(root) === defaultDataRoot(path.dirname(path.dirname(path.resolve(root))))) {
    throw new EvalError('E_EVAL_DATA_ROOT', 'CCMEM_DATA_ROOT must name an isolated directory, never the production store');
  }
  if (process.env.CCMEM_DATA_ROOT !== root) {
    throw new EvalError('E_EVAL_DATA_ROOT', `CCMEM_DATA_ROOT is ${process.env.CCMEM_DATA_ROOT ?? 'unset'}, the replay was given ${root}`);
  }
  if (existsSync(root) && readdirSync(root).length > 0) {
    throw new EvalError('E_EVAL_DATA_ROOT', `${root} is not empty; each replay starts from a fresh copy`);
  }
}

const ALL_OFF = { merge: false, abstract: false, aging: false };
/** `latest` is not compared: it shows how much the approximated exits can matter. `lexical` answers without an embedding. */
export const ARMS = Object.freeze({
  full: {},
  'no-merge': { population: { merge: false } },
  'no-abstract': { population: { abstract: false } },
  'no-aging': { population: { aging: false } },
  'no-floor': { floor: false },
  'no-scope': { scope: false },
  'no-maintenance': { population: ALL_OFF },
  naive: { population: ALL_OFF, floor: false, scope: false },
  recent: { recent: true },
  lexical: { lexical: true },
  latest: { population: { latest: true } }
});

const AUDIT_ACTIONS = ['synthesis_dedup_merged', 'memory_expired', 'security_quarantine_in', 'revalidation_quarantine_in',
  'security_quarantine_released', 'trust_floor_archive_reverted', 'lifecycle_flagged', 'lifecycle_reverted', 'memory_unarchived'];

/** The lifecycle facts of a frozen store. Reads ids, states and times only, never content. */
export function readFacts(db, { frozenAt, archiveWaitMs }) {
  const deliveries = db.prepare(`SELECT injected_ids AS ids, recorded_at AS ts FROM memory_feedback WHERE injection_source = 'user_prompt_submit'
    UNION ALL SELECT mem_ids, created_at FROM recent_injections`).all()
    .flatMap(({ ids, ts }) => JSON.parse(ids).map((id) => ({ id: Number(id), ts: Number(ts) })));
  return deriveFacts({
    rows: db.prepare('SELECT id, created_at, updated_at, decay_status, expires_at, source, root_id FROM memories').all(),
    audits: db.prepare(`SELECT action, ts, affected_ids, details FROM audit_log WHERE action IN (${AUDIT_ACTIONS.map(() => '?').join(',')})`).all(...AUDIT_ACTIONS),
    deliveries, frozenAt, archiveWaitMs
  });
}

const toEvents = (intervals) => [...intervals].flatMap(([id, spans]) => spans.flatMap(({ from, to }) => [{ ts: from, id, on: true }, { ts: to, id, on: false }]))
  .filter((event) => event.ts !== Infinity)
  .sort((a, b) => a.ts - b.ts || Number(a.on) - Number(b.on));

/** `dataRoot` must be an empty directory CCMEM_DATA_ROOT already points at. Returns one row per case, in time order. */
export async function replayArm({ bundleDir, manifest, cases, arm, dataRoot }) {
  const spec = ARMS[arm];
  if (!spec) throw new Error(`unknown arm ${arm}; one of ${Object.keys(ARMS).join(', ')}`);
  assertIsolatedRoot(dataRoot);
  copyFileSync(path.join(bundleDir, 'work.db'), path.join(dataRoot, 'global.db'), constants.COPYFILE_FICLONE);
  copyFileSync(path.join(bundleDir, 'config.json'), path.join(dataRoot, 'config.json'));
  delete process.env.CCMEM_CONFIG_PATH;
  const { openDb } = await import('../../lib/db.mjs');
  const { loadConfig } = await import('../../lib/config.mjs');
  const { promptLimit, retrieveMemories } = await import('../../lib/retrieval.mjs');
  const { createVectorIndex } = await import('../../lib/vector-index.mjs');

  const frozen = loadConfig();
  const config = {
    ...frozen,
    ...(spec.scope === false ? { eval: { ...frozen.eval, disable_scope_isolation: true } } : {}),
    ...(spec.floor === false ? { retrieval: {} } : {})
  };
  const k = promptLimit(config);
  const db = openDb();
  const vectorIndex = createVectorIndex({ open: () => openDb() });
  try {
    const events = toEvents(intervalsFor(readFacts(db, manifest), spec.population));
    // Retrieval compares expires_at with today's clock; the date is already an interval end, so the column must not act again.
    db.exec("UPDATE memories SET expires_at = NULL, status = 'active', decay_status = 'archived'");
    const setState = db.prepare('UPDATE memories SET decay_status = ? WHERE id = ?');
    const sessionRows = db.prepare("SELECT id FROM memories WHERE session_id = ? AND decay_status = 'active'");
    const newest = db.prepare(`SELECT id, content FROM memories WHERE decay_status = 'active' AND (scope = 'global' OR project_key = ?)
      ORDER BY created_at DESC, id DESC LIMIT ?`);
    const show = (ids, state) => {
      db.exec('BEGIN');
      for (const id of ids) setState.run(state, id);
      db.exec('COMMIT');
    };

    const out = [];
    let at = 0;
    for (const testCase of [...cases].sort((a, b) => a.askedAt - b.askedAt || a.id.localeCompare(b.id))) {
      const changed = new Map();
      for (; at < events.length && events[at].ts <= testCase.askedAt; at += 1) changed.set(events[at].id, events[at].on);
      show([...changed].filter(([, on]) => on).map(([id]) => id), 'active');
      show([...changed].filter(([, on]) => !on).map(([id]) => id), 'archived');
      // Hidden before retrieval: filtering them afterwards would leave empty slots.
      const own = testCase.sessionId ? sessionRows.all(testCase.sessionId).map((row) => row.id) : [];
      show(own, 'archived');
      const outcome = spec.recent
        ? { rows: newest.all(testCase.projectKey, k), retrievalPath: 'recent' }
        : await retrieveMemories(db, testCase.prompt, testCase.projectKey, config, {
          now: testCase.askedAt,
          ...(spec.lexical ? { forceLexical: true } : { queryVec: new Float32Array(testCase.vector), queryVecSig: manifest.signature, vectorIndex })
        });
      show(own, 'active');
      const rows = outcome.rows.slice(0, k);
      out.push({ id: testCase.id, ids: rows.map((row) => Number(row.id)), chars: rows.reduce((sum, row) => sum + row.content.length, 0), path: outcome.retrievalPath ?? null });
    }
    return out;
  } finally {
    vectorIndex.close?.();
    db.close();
  }
}
