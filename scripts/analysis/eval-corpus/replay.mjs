/**
 * Replays Orca's two memory reads on a fresh copy of a frozen bundle:
 *   A = Orca's default bundle (orca-run-memory-v1, every visible row, Orca's selectMemoryRows);
 *   B = ORCA_CCMEM_TASK_RECALL=1 (orca-task-memory-v1 in ccmem order), same token budget.
 * The prompt hook is evaluated by history-eval.mjs. The AND-vs-OR, segmented-AND and hook-replacement arms went with the
 * code they measured (spec 2026-12-24-session-scoped-recall-design.md §4); ccmem 1f91e5b is the last commit with them.
 *
 * The caller must already have pointed CCMEM_DATA_ROOT at `dataRoot` before importing the store modules: getDataRoot()
 * is read at call time, and the replay checks it rather than trusting it.
 */
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defaultDataRoot } from '../../lib/paths.mjs';

import { sha256File } from './snapshot.mjs';

export class EvalError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/** The production store, or anything that is not a dedicated directory, is refused by name. */
export function assertIsolatedRoot(root) {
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

/** Hash, schema and signature checks of the frozen files, each a named refusal before anything is scored. */
function verifyBundleFiles(bundleDir, manifest, latestSchema) {
  for (const [name, expected] of Object.entries(manifest.files ?? {})) {
    const file = path.join(bundleDir, name);
    if (!existsSync(file)) throw new EvalError('E_EVAL_BUNDLE', `${name} is missing`);
    const actual = sha256File(file);
    if (actual !== expected) throw new EvalError('E_EVAL_BUNDLE', `${name} sha256 ${actual} does not match the manifest's ${expected}`);
  }
  if (!manifest.files?.['snapshot.db'] || !manifest.files?.['config.json']) throw new EvalError('E_EVAL_BUNDLE', 'manifest does not hash snapshot.db and config.json');
  if (Number(manifest.schemaVersion) > latestSchema) {
    throw new EvalError('E_EVAL_BUNDLE', `snapshot schema ${manifest.schemaVersion} is newer than this code's ${latestSchema}`);
  }
}

export const ARMS = 'orca-ranked';

// Mirror of Orca src/memory/bundle.ts (selectMemoryRows + estimateMemoryTokens + MEMORY_DEFAULT_BUDGET_TOKENS); the
// eval needs Orca's delivered ids, not ccmem's export, and Orca is not a dependency of ccmem.
const ORCA_BUDGET_TOKENS = 1200;
const ORCA_HEADER = '## ccmem context\n';
function orcaTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 4) + other;
}
export function orcaSelect(rows, preserveRank) {
  const seen = new Set();
  const tagsOf = (row) => (row.tags ? JSON.parse(row.tags) : []);
  const ranked = rows
    .filter((row) => !tagsOf(row).includes('retrieval_only') || tagsOf(row).includes('orca-correction'))
    .filter((row) => (seen.has(row.id) ? false : (seen.add(row.id), true)));
  if (!preserveRank) {
    ranked.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.trust_score ?? 0) - (a.trust_score ?? 0)
      || b.updated_at - a.updated_at || Number(a.id) - Number(b.id));
  }
  const lines = [];
  const selected = [];
  for (const row of ranked) {
    const line = `- (${row.type}) ${row.content}`;
    if (orcaTokens(`${ORCA_HEADER}${[...lines, line].join('\n')}\n`) > ORCA_BUDGET_TOKENS) continue;
    lines.push(line);
    selected.push(Number(row.id));
  }
  return selected;
}

/**
 * Every case replayed under both arms. Returns per case the two id lists, the same-session rows (excluded: extracted from
 * the conversation the prompt came from), and the two one-sided differences without them.
 */
export async function replayBundle({ bundleDir, manifest, cases, dataRoot }) {
  assertIsolatedRoot(dataRoot);
  if (manifest.arms !== ARMS) throw new EvalError('E_EVAL_BUNDLE', `this code replays ${ARMS}, the bundle was built for ${JSON.stringify(manifest.arms)}`);
  const { latestMigrationVersion, openDb } = await import('../../lib/db.mjs');
  const { cmdRunMemoryExport, cmdTaskMemoryExport } = await import('../../lib/cmd/export.mjs');
  verifyBundleFiles(bundleDir, manifest, latestMigrationVersion());
  copyFileSync(path.join(bundleDir, 'snapshot.db'), path.join(dataRoot, 'global.db'));
  copyFileSync(path.join(bundleDir, 'config.json'), path.join(dataRoot, 'config.json'));
  delete process.env.CCMEM_CONFIG_PATH;

  const db = openDb();
  const { asOf } = manifest;
  try {
    const sessionOf = db.prepare('SELECT session_id FROM memories WHERE id = ?');
    return cases.map(({ id, prompt, projectKey, sessionId }) => {
      const run = cmdRunMemoryExport(db, { projectKey, asOf });
      const task = cmdTaskMemoryExport(db, { projectKey, query: prompt, asOf });
      const A = orcaSelect(run.memories, false);
      const B = task ? orcaSelect(task.memories, true) : [];
      const excluded = [...new Set([...A, ...B])]
        .filter((row) => sessionId && sessionOf.get(row)?.session_id === sessionId)
        .sort((a, b) => a - b);
      const only = (list, other) => list.filter((row) => !excluded.includes(row) && !other.includes(row));
      return {
        id, A, B, pathA: 'orca-run-memory-v1', pathB: task ? 'orca-task-memory-v1' : 'unavailable',
        excluded, onlyA: only(A, B), onlyB: only(B, A)
      };
    });
  } finally {
    db.close();
  }
}

/** Content of the given memory ids from the frozen snapshot (read-only), for the judge and the owner's flip rows. */
export function readMemories(snapshotPath, ids) {
  const db = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const get = db.prepare('SELECT id, type, scope, content FROM memories WHERE id = ?');
    return new Map(ids.map((id) => {
      const row = get.get(id);
      if (!row) throw new EvalError('E_EVAL_BUNDLE', `memory ${id} is not in the snapshot`);
      return [id, { id: Number(row.id), type: row.type, scope: row.scope, content: row.content }];
    }));
  } finally {
    db.close();
  }
}
